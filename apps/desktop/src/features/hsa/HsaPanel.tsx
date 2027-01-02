/**
 * HSA Reimbursement Planner, Distributions, Corrections & IRS Audit Binder Export (`M3b`).
 */

import { useMemo, useState } from 'react';
import { Download, Plus } from 'lucide-react';
import { planHsaReimbursement, type RowMutation } from '../../../../../packages/core/src/index';
import { formatCents, formatGradeLabel, parseDollarsToCentsInput, todayIsoDate } from '../../lib/money';
import { saveZipFile } from '../../lib/platformHost';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';
import { HsaCorrectionModal } from './HsaCorrectionModal';

export function HsaPanel() {
  const session = useVaultSession();
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [targetDollars, setTargetDollars] = useState('');
  const [includeGradeB, setIncludeGradeB] = useState(false);
  const [drawDate, setDrawDate] = useState(todayIsoDate());
  const [confirmNum, setConfirmNum] = useState('');
  const [unlinkedAmount, setUnlinkedAmount] = useState('');
  const [exportYear, setExportYear] = useState('all');
  const [showCorrModal, setShowCorrModal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const accountsQuery = useVaultQuery<{
    id: string;
    custodian_name: string;
    effective_established_date: string;
    owner_name: string;
    available_cents: number;
  }>(`
    SELECT
      ha.id, ha.custodian_name, ha.effective_established_date, p.display_name AS owner_name,
      COALESCE((
        SELECT SUM(r.available_from_account_cents)
        FROM v_hsa_account_reimbursable r
        WHERE r.hsa_account_id = ha.id
      ), 0) AS available_cents
    FROM hsa_accounts ha
    JOIN persons p ON p.id = ha.owner_person_id
    WHERE ha.deleted_at IS NULL
    ORDER BY ha.effective_established_date ASC
  `);

  const activeAccountId = selectedAccountId || accountsQuery.rows[0]?.id || '';

  const candidatesQuery = useVaultQuery<{
    expense_id: string;
    service_start_date: string;
    expense_incurred_date: string;
    payee_or_provider: string;
    person_name: string;
    available_from_account_cents: number;
    substantiation_grade: string;
    single_alloc_id: string | null;
  }>(
    activeAccountId
      ? `
        SELECT
          r.expense_id,
          e.service_start_date,
          e.expense_incurred_date,
          e.payee_or_provider,
          p.display_name AS person_name,
          r.available_from_account_cents,
          v.substantiation_grade,
          CASE WHEN (
            SELECT COUNT(*) FROM payment_allocations pa
            JOIN payment_transactions pt ON pt.id = pa.payment_id
            WHERE pa.expense_id = r.expense_id AND pa.deleted_at IS NULL
              AND pt.deleted_at IS NULL AND pt.payment_status = 'paid'
              AND pt.paid_directly_with_hsa = 0 AND pa.allocated_cents > 0
          ) = 1 THEN (
            SELECT pa.id FROM payment_allocations pa
            JOIN payment_transactions pt ON pt.id = pa.payment_id
            WHERE pa.expense_id = r.expense_id AND pa.deleted_at IS NULL
              AND pt.deleted_at IS NULL AND pt.payment_status = 'paid'
              AND pt.paid_directly_with_hsa = 0 AND pa.allocated_cents > 0
            LIMIT 1
          ) ELSE NULL END AS single_alloc_id
        FROM v_hsa_account_reimbursable r
        JOIN v_expense_substantiation v ON v.expense_id = r.expense_id
        JOIN expenses e ON e.id = r.expense_id
        JOIN persons p ON p.id = e.person_id
        WHERE r.hsa_account_id = ? AND r.available_from_account_cents > 0
        ORDER BY e.expense_incurred_date ASC
      `
      : 'SELECT 1 WHERE 0',
    activeAccountId ? [activeAccountId] : [],
  );

  const distsQuery = useVaultQuery<{
    distribution_id: string;
    hsa_account_id: string;
    custodian_name: string;
    tax_year: number;
    distribution_date: string;
    total_cents: number;
    net_allocated_lines_cents: number;
    unsubstantiated_distribution_cents: number;
    confirmation_number: string | null;
  }>(`
    SELECT
      a.distribution_id, a.hsa_account_id, ha.custodian_name, a.tax_year,
      a.distribution_date, a.total_cents, a.net_allocated_lines_cents,
      a.unsubstantiated_distribution_cents, hd.confirmation_number
    FROM v_hsa_distribution_audit a
    JOIN hsa_distributions hd ON hd.id = a.distribution_id
    JOIN hsa_accounts ha ON ha.id = a.hsa_account_id
    ORDER BY a.distribution_date DESC
  `);

  const distLinesQuery = useVaultQuery<{
    id: string;
    distribution_id: string;
    expense_id: string;
    payee_or_provider: string;
    amount_cents: number;
  }>(`
    SELECT l.id, l.distribution_id, l.expense_id, e.payee_or_provider, l.amount_cents
    FROM hsa_distribution_lines l
    JOIN expenses e ON e.id = l.expense_id
    WHERE l.deleted_at IS NULL
    ORDER BY l.created_at DESC
  `);

  const corrQuery = useVaultQuery<{
    id: string;
    correction_date: string;
    correction_type: string;
    amount_cents: number;
    custodian_status: string;
    applies_to_unlinked_balance: number;
    distribution_id: string | null;
    hsa_card_payment_id: string | null;
  }>(`
    SELECT id, correction_date, correction_type, amount_cents, custodian_status,
           applies_to_unlinked_balance, distribution_id, hsa_card_payment_id
    FROM hsa_distribution_corrections
    WHERE deleted_at IS NULL
    ORDER BY correction_date DESC
  `);

  const cardAllocsQuery = useVaultQuery<{
    payment_id: string;
    expense_id: string;
    payment_date: string;
    payee: string;
    provider: string;
    allocated_cents: number;
  }>(`
    SELECT pa.payment_id, pa.expense_id, pt.payment_date, pt.payee,
           e.payee_or_provider AS provider, pa.allocated_cents
    FROM payment_allocations pa
    JOIN payment_transactions pt ON pt.id = pa.payment_id
    JOIN expenses e ON e.id = pa.expense_id
    WHERE pa.deleted_at IS NULL AND pt.deleted_at IS NULL
      AND pt.payment_status = 'paid' AND pt.paid_directly_with_hsa = 1
      AND pa.allocated_cents > 0
    ORDER BY pt.payment_date DESC
  `);

  const replacementExpQuery = useVaultQuery<{
    expense_id: string;
    service_start_date: string;
    payee_or_provider: string;
    available_to_reimburse_cents: number;
  }>(`
    SELECT v.expense_id, e.service_start_date, e.payee_or_provider, v.available_to_reimburse_cents
    FROM v_expense_substantiation v
    JOIN expenses e ON e.id = v.expense_id
    WHERE v.available_to_reimburse_cents > 0 AND e.deleted_at IS NULL
    ORDER BY e.service_start_date ASC
  `);

  const yearsQuery = useVaultQuery<{ yr: number }>(
    'SELECT DISTINCT plan_year AS yr FROM expenses WHERE deleted_at IS NULL UNION SELECT DISTINCT tax_year AS yr FROM hsa_distributions WHERE deleted_at IS NULL ORDER BY yr DESC',
  );

  const plan = useMemo(() => {
    const parsedTarget = targetDollars.trim()
      ? parseDollarsToCentsInput(targetDollars, { allowZero: false })
      : null;
    return planHsaReimbursement(
      candidatesQuery.rows.map((r) => ({
        expenseId: r.expense_id,
        serviceDate: r.service_start_date,
        incurredDate: r.expense_incurred_date,
        provider: r.payee_or_provider,
        personName: r.person_name,
        availableFromAccountCents: Number(r.available_from_account_cents),
        substantiationGrade: r.substantiation_grade,
        singleCashAllocationId: r.single_alloc_id,
      })),
      { targetCents: parsedTarget, includeGradeB },
    );
  }, [candidatesQuery.rows, targetDollars, includeGradeB]);

  async function handleRecordPlannedDraw() {
    if (!activeAccountId || plan.lines.length === 0 || plan.totalPlannedCents <= 0) return;
    setBusy(true);
    setNotice(null);
    try {
      const now = new Date().toISOString();
      const distId = `dist_${crypto.randomUUID()}`;
      const writeSet: RowMutation[] = [
        {
          op: 'insert',
          table: 'hsa_distributions',
          pk: { id: distId },
          after: {
            id: distId,
            hsa_account_id: activeAccountId,
            tax_year: Number(drawDate.slice(0, 4)),
            distribution_date: drawDate,
            total_cents: plan.totalPlannedCents,
            confirmation_number: confirmNum.trim() || null,
            created_at: now,
          },
        },
      ];
      for (const line of plan.lines) {
        const lineId = `line_${crypto.randomUUID()}`;
        writeSet.push({
          op: 'insert',
          table: 'hsa_distribution_lines',
          pk: { id: lineId },
          after: {
            id: lineId,
            distribution_id: distId,
            expense_id: line.expenseId,
            allocation_id: line.allocationId,
            amount_cents: line.plannedCents,
            created_at: now,
          },
        });
      }
      await session.commit('RecordHsaDistribution', writeSet, {
        distributionId: distId,
        totalCents: plan.totalPlannedCents,
        lineCount: plan.lines.length,
      });
      setTargetDollars('');
      setConfirmNum('');
      setNotice({
        kind: 'ok',
        text: `Recorded distribution of ${formatCents(plan.totalPlannedCents)} across ${plan.lines.length} expense(s).`,
      });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleRecordUnlinkedDraw() {
    const cents = parseDollarsToCentsInput(unlinkedAmount, { allowZero: false });
    if (!activeAccountId || cents === null || cents <= 0) {
      setNotice({ kind: 'err', text: 'Select an HSA account and enter a positive unlinked draw amount.' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const distId = `dist_${crypto.randomUUID()}`;
      await session.commit('RecordUnlinkedHsaDistribution', [
        {
          op: 'insert',
          table: 'hsa_distributions',
          pk: { id: distId },
          after: {
            id: distId,
            hsa_account_id: activeAccountId,
            tax_year: Number(drawDate.slice(0, 4)),
            distribution_date: drawDate,
            total_cents: cents,
            confirmation_number: confirmNum.trim() || null,
            notes: 'Unlinked lump-sum draw',
            created_at: new Date().toISOString(),
          },
        },
      ]);
      setUnlinkedAmount('');
      setNotice({
        kind: 'ok',
        text: `Recorded unlinked draw of ${formatCents(cents)}. Appears in Needs Attention until substantiated or repaid.`,
      });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateCorrectionStatus(id: string, nextStatus: 'accepted_mistaken_return' | 'rejected') {
    setNotice(null);
    try {
      await session.commit('UpdateCorrectionStatus', [
        {
          op: 'update',
          table: 'hsa_distribution_corrections',
          pk: { id },
          after: { custodian_status: nextStatus },
        },
      ]);
      setNotice({ kind: 'ok', text: `Updated correction status to ${nextStatus.replaceAll('_', ' ')}.` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handleExportAuditZip() {
    setBusy(true);
    setNotice(null);
    try {
      const taxYear = exportYear === 'all' ? 'all' : Number(exportYear);
      const built = await session.exportIrsAuditZip({
        taxYear,
        hsaAccountId: activeAccountId || undefined,
      });
      const savedPath = await saveZipFile(built.filename, built.zipBytes);
      if (savedPath) {
        setNotice({
          kind: 'ok',
          text: `Saved IRS audit binder (${built.expenseCount} expenses, ${built.distributionCount} distributions, ${built.documentCount} files).`,
        });
      }
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">HSA planner and audit binder</h1>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <select value={exportYear} onChange={(e) => setExportYear(e.target.value)} className="px-2.5 py-1.5">
            <option value="all">All tax years</option>
            {yearsQuery.rows.map((y) => (
              <option key={y.yr} value={String(y.yr)}>
                {y.yr}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleExportAuditZip()}
            className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium"
            style={{ border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
          >
            <Download size={14} />
            Export IRS audit zip
          </button>
          <button
            type="button"
            onClick={() => setShowCorrModal(true)}
            className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium"
            style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
          >
            <Plus size={14} />
            Record correction
          </button>
        </div>
      </div>

      {notice ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor: notice.kind === 'ok' ? 'var(--accent-tint)' : 'var(--status-crimson-bg)',
            border: `1px solid ${notice.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson-border)'}`,
            color: notice.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson)',
          }}
        >
          {notice.text}
        </div>
      ) : null}

      <section
        className="space-y-4 rounded-xl p-5"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div className="flex flex-wrap items-end justify-between gap-3 text-sm">
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1">
              <span>HSA account</span>
              <select
                value={activeAccountId}
                onChange={(e) => setSelectedAccountId(e.target.value)}
                className="block min-w-[200px] px-2.5 py-1.5"
              >
                {accountsQuery.rows.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.custodian_name} ({a.owner_name}), {formatCents(Number(a.available_cents))}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span>Target draw ($)</span>
              <input
                type="text"
                inputMode="decimal"
                placeholder="Max available"
                value={targetDollars}
                onChange={(e) => setTargetDollars(e.target.value)}
                className="block w-36 px-2.5 py-1.5 text-right tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span>Draw date</span>
              <input type="date" value={drawDate} onChange={(e) => setDrawDate(e.target.value)} className="block px-2.5 py-1.5" />
            </label>
            <label className="space-y-1">
              <span>Confirmation #</span>
              <input type="text" value={confirmNum} onChange={(e) => setConfirmNum(e.target.value)} placeholder="Optional" className="block w-32 px-2.5 py-1.5" />
            </label>
            <label className="flex items-center gap-2 pb-1.5">
              <input type="checkbox" checked={includeGradeB} onChange={(e) => setIncludeGradeB(e.target.checked)} />
              <span>Include Grade B / B auto</span>
            </label>
          </div>
          <button
            type="button"
            disabled={busy || plan.lines.length === 0}
            onClick={() => void handleRecordPlannedDraw()}
            className="hl-transition rounded-md px-4 py-1.5 font-medium disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
          >
            Record draw ({formatCents(plan.totalPlannedCents)})
          </button>
        </div>

        <div className="flex flex-wrap gap-6 text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
          <span>Eligible pool: {formatCents(plan.totalEligiblePoolCents)}</span>
          <span>Planned lines: {plan.lines.length}</span>
          {plan.shortfallCents > 0 ? (
            <span style={{ color: 'var(--status-amber)' }}>Shortfall: {formatCents(plan.shortfallCents)}</span>
          ) : null}
        </div>

        {plan.lines.length > 0 ? (
          <div className="overflow-x-auto border-t pt-3" style={{ borderColor: 'var(--border-hairline)' }}>
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-hairline)' }}>
                  <th className="py-2 pr-4 font-medium">Incurred date</th>
                  <th className="py-2 pr-4 font-medium">Provider</th>
                  <th className="py-2 pr-4 font-medium">Member</th>
                  <th className="py-2 pr-4 font-medium">Grade</th>
                  <th className="py-2 text-right font-medium">Planned draw</th>
                </tr>
              </thead>
              <tbody>
                {plan.lines.map((line) => (
                  <tr key={line.expenseId} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                    <td className="py-2 pr-4 tabular-nums">{line.incurredDate}</td>
                    <td className="py-2 pr-4">{line.provider}</td>
                    <td className="py-2 pr-4">{line.personName}</td>
                    <td className="py-2 pr-4">{formatGradeLabel(line.substantiationGrade)}</td>
                    <td className="py-2 text-right tabular-nums font-medium">{formatCents(line.plannedCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        <div
          className="flex flex-wrap items-center gap-2 border-t pt-3 text-sm"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <span style={{ color: 'var(--text-muted)' }}>Need to track a lump-sum draw before linking receipts?</span>
          <input
            type="text"
            inputMode="decimal"
            placeholder="Amount $"
            value={unlinkedAmount}
            onChange={(e) => setUnlinkedAmount(e.target.value)}
            className="w-28 px-2.5 py-1 text-right tabular-nums"
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleRecordUnlinkedDraw()}
            className="hl-transition rounded-md px-3 py-1 font-medium"
            style={{ border: '1px solid var(--border-hairline)' }}
          >
            Record unlinked draw
          </button>
        </div>
      </section>

      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div
          className="rounded-xl"
          style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
        >
          <div className="px-5 py-3.5" style={{ borderBottom: '1px solid var(--border-hairline)' }}>
            <h2 className="text-sm font-semibold">Distributions</h2>
          </div>
          {distsQuery.rows.length === 0 ? (
            <div className="px-5 py-6 text-sm" style={{ color: 'var(--text-muted)' }}>
              No HSA distributions recorded yet.
            </div>
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {distsQuery.rows.map((d) => (
                <div key={d.distribution_id} className="flex items-center justify-between gap-3 px-5 py-3 text-sm">
                  <div>
                    <div className="font-medium">
                      {d.custodian_name} ({d.distribution_date})
                    </div>
                    <div className="tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      Linked {formatCents(Number(d.net_allocated_lines_cents))} of {formatCents(Number(d.total_cents))}
                    </div>
                  </div>
                  <div className="text-right tabular-nums">
                    <div className="font-semibold">{formatCents(Number(d.total_cents))}</div>
                    {Number(d.unsubstantiated_distribution_cents) > 0 ? (
                      <div style={{ color: 'var(--status-crimson)' }}>
                        Unlinked {formatCents(Number(d.unsubstantiated_distribution_cents))}
                      </div>
                    ) : null}
                  </div>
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
            <h2 className="text-sm font-semibold">Corrections and repayments</h2>
          </div>
          {corrQuery.rows.length === 0 ? (
            <div className="px-5 py-6 text-sm" style={{ color: 'var(--text-muted)' }}>
              No distribution or card corrections recorded.
            </div>
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {corrQuery.rows.map((c) => (
                <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-sm">
                  <div>
                    <div className="font-medium">
                      {c.correction_type.replaceAll('_', ' ')} ({c.correction_date})
                    </div>
                    <div style={{ color: 'var(--text-muted)' }}>
                      Status: {c.custodian_status.replaceAll('_', ' ')}
                      {c.applies_to_unlinked_balance === 1 ? ', unlinked balance' : c.hsa_card_payment_id ? ', HSA card' : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="tabular-nums font-semibold">{formatCents(Number(c.amount_cents))}</span>
                    {c.custodian_status === 'pending' && c.correction_type === 'mistaken_dist_repayment' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleUpdateCorrectionStatus(c.id, 'accepted_mistaken_return')}
                          className="rounded px-2 py-0.5 text-xs font-medium"
                          style={{ border: '1px solid var(--accent-primary)', color: 'var(--accent-primary)' }}
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleUpdateCorrectionStatus(c.id, 'rejected')}
                          className="rounded px-2 py-0.5 text-xs font-medium"
                          style={{ border: '1px solid var(--border-hairline)', color: 'var(--status-crimson)' }}
                        >
                          Reject
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {showCorrModal ? (
        <HsaCorrectionModal
          distributions={distsQuery.rows}
          distLines={distLinesQuery.rows}
          cardAllocs={cardAllocsQuery.rows}
          replacementExpenses={replacementExpQuery.rows}
          onClose={() => setShowCorrModal(false)}
          onSaved={(msg) => {
            setShowCorrModal(false);
            setNotice({ kind: 'ok', text: msg });
          }}
        />
      ) : null}
    </div>
  );
}
