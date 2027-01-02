/**
 * Expense Detail Drawer (`M3b`): Documents + `<DocumentPreview>`, itemized lines,
 * obligation adjustments, other reimbursements, and claim revisions (`00 -> 01` & secondary COB).
 */

import { useState } from 'react';
import { FilePlus2, Trash2, X } from 'lucide-react';
import type { RowMutation } from '../../../../../packages/core/src/index';
import {
  VaultDocumentModal,
  type VaultDocumentPreviewTarget,
} from '../../components/VaultDocumentModal';
import {
  centsToDollarsInput,
  DOC_TYPE_LABELS,
  formatCents,
  parseDollarsToCentsInput,
  todayIsoDate,
} from '../../lib/money';
import { pickDocumentFile } from '../../lib/platformHost';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';

interface ExpenseDetailDrawerProps {
  expenseId: string | null;
  onClose: () => void;
  onEdit: () => void;
  onOpenWhy: (expenseId: string) => void;
}

export function ExpenseDetailDrawer({
  expenseId,
  onClose,
  onEdit,
  onOpenWhy,
}: ExpenseDetailDrawerProps) {
  const session = useVaultSession();
  const [previewTarget, setPreviewTarget] = useState<VaultDocumentPreviewTarget | null>(null);
  const [docType, setDocType] = useState<'eob' | 'itemized_receipt' | 'payment_proof' | 'lmn'>('eob');
  const [docAmount, setDocAmount] = useState('');
  const [itemDesc, setItemDesc] = useState('');
  const [itemAmt, setItemAmt] = useState('');
  const [itemElig, setItemElig] = useState<'eligible' | 'ineligible' | 'conditional_lmn'>('eligible');
  const [adjType, setAdjType] = useState('charity_writeoff');
  const [adjAmt, setAdjAmt] = useState('');
  const [adjNotes, setAdjNotes] = useState('');
  const [reimbSource, setReimbSource] = useState('fsa');
  const [reimbPayer, setReimbPayer] = useState('');
  const [reimbAmt, setReimbAmt] = useState('');
  const [revRank, setRevRank] = useState<'primary' | 'secondary'>('primary');
  const [revResp, setRevResp] = useState('');
  const [revAllowed, setRevAllowed] = useState('');
  const [revClaimId, setRevClaimId] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const expQuery = useVaultQuery<{
    id: string;
    payee_or_provider: string;
    service_start_date: string;
    description: string;
    base_obligation_cents: number;
    effective_obligation_cents: number;
    available_to_reimburse_cents: number;
    substantiation_grade: string;
  }>(
    expenseId
      ? `SELECT e.id, e.payee_or_provider, e.service_start_date, e.description, e.base_obligation_cents,
                v.effective_obligation_cents, v.available_to_reimburse_cents, v.substantiation_grade
         FROM expenses e JOIN v_expense_substantiation v ON v.expense_id = e.id WHERE e.id = ?`
      : 'SELECT 1 WHERE 0',
    expenseId ? [expenseId] : [],
  );

  const docsQuery = useVaultQuery<{
    link_id: string;
    document_id: string;
    blob_id: string;
    mime_type: string;
    doc_type: string;
    standardized_filename: string;
    documented_amount_cents: number | null;
  }>(
    expenseId
      ? `SELECT dl.id AS link_id, d.id AS document_id, d.blob_id, d.mime_type, d.doc_type,
                d.standardized_filename, d.documented_amount_cents
         FROM document_links dl JOIN documents d ON d.id = dl.document_id
         WHERE dl.target_type = 'expense' AND dl.target_id = ? AND dl.deleted_at IS NULL AND d.deleted_at IS NULL
         ORDER BY d.created_at DESC`
      : 'SELECT 1 WHERE 0',
    expenseId ? [expenseId] : [],
  );

  const itemsQuery = useVaultQuery<{
    id: string;
    line_index: number;
    description: string;
    amount_cents: number;
    hsa_eligibility: string;
  }>(
    expenseId
      ? 'SELECT id, line_index, description, amount_cents, hsa_eligibility FROM expense_items WHERE expense_id = ? AND deleted_at IS NULL ORDER BY line_index ASC'
      : 'SELECT 1 WHERE 0',
    expenseId ? [expenseId] : [],
  );

  const adjQuery = useVaultQuery<{
    id: string;
    adjustment_type: string;
    delta_cents: number;
    effective_date: string;
    notes: string | null;
  }>(
    expenseId
      ? 'SELECT id, adjustment_type, delta_cents, effective_date, notes FROM obligation_adjustments WHERE expense_id = ? AND deleted_at IS NULL ORDER BY effective_date DESC'
      : 'SELECT 1 WHERE 0',
    expenseId ? [expenseId] : [],
  );

  const reimbQuery = useVaultQuery<{
    id: string;
    source_type: string;
    payer_name: string;
    amount_cents: number;
    reimbursed_date: string;
    status: string;
  }>(
    expenseId
      ? 'SELECT id, source_type, payer_name, amount_cents, reimbursed_date, status FROM expense_reimbursements WHERE expense_id = ? AND deleted_at IS NULL ORDER BY reimbursed_date DESC'
      : 'SELECT 1 WHERE 0',
    expenseId ? [expenseId] : [],
  );

  const revQuery = useVaultQuery<{
    id: string;
    payer_rank: string;
    revision_number: number;
    raw_claim_id: string | null;
    patient_responsibility_cents: number;
    allowed_cents: number | null;
    superseded_by_revision_id: string | null;
    based_on_primary_revision_id: string | null;
  }>(
    expenseId
      ? `SELECT id, payer_rank, revision_number, raw_claim_id, patient_responsibility_cents, allowed_cents,
                superseded_by_revision_id, based_on_primary_revision_id
         FROM claim_revisions WHERE expense_id = ? AND deleted_at IS NULL ORDER BY payer_rank ASC, revision_number DESC`
      : 'SELECT 1 WHERE 0',
    expenseId ? [expenseId] : [],
  );

  if (!expenseId) return null;
  const exp = expQuery.rows[0];

  async function runAction(fn: () => Promise<void>, okText: string) {
    setMsg(null);
    try {
      await fn();
      setMsg({ kind: 'ok', text: okText });
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handleAttachDoc() {
    if (!expenseId) return;
    const picked = await pickDocumentFile('Attach document to expense');
    if (!picked) return;
    const amt = docAmount.trim() ? parseDollarsToCentsInput(docAmount, { allowZero: false }) : null;
    if (docAmount.trim() && amt === null) {
      setMsg({ kind: 'err', text: 'Invalid documented dollar amount.' });
      return;
    }
    await runAction(async () => {
      await session.writeBlobAndCommit({
        bytes: picked.bytes,
        docType,
        filename: picked.name,
        mimeType: picked.mimeType,
        documentedAmountCents: amt,
        linkTarget: { targetType: 'expense', targetId: expenseId },
      });
      setDocAmount('');
    }, `Attached ${picked.name}.`);
  }

  async function handleAddItem() {
    if (!expenseId) return;
    const cents = parseDollarsToCentsInput(itemAmt, { allowZero: true });
    if (!itemDesc.trim() || cents === null) {
      setMsg({ kind: 'err', text: 'Enter item description and valid amount.' });
      return;
    }
    await runAction(async () => {
      const maxRow = await session.querySql<{ max_idx: number | null }>(
        'SELECT MAX(line_index) AS max_idx FROM expense_items WHERE expense_id = ?',
        [expenseId],
      );
      const nextIdx = Number(maxRow[0]?.max_idx ?? -1) + 1;
      const itemId = `ei_${crypto.randomUUID()}`;
      await session.commit('AddExpenseItem', [
        {
          op: 'insert',
          table: 'expense_items',
          pk: { id: itemId },
          after: {
            id: itemId,
            expense_id: expenseId,
            line_index: nextIdx,
            description: itemDesc.trim(),
            amount_cents: cents,
            hsa_eligibility: itemElig,
          },
        },
      ]);
      setItemDesc('');
      setItemAmt('');
    }, 'Added itemized line.');
  }

  async function handleAddAdjustment() {
    if (!expenseId) return;
    const delta = parseDollarsToCentsInput(adjAmt, { allowNegative: true, allowZero: false });
    if (delta === null) {
      setMsg({ kind: 'err', text: 'Enter a nonzero signed adjustment amount (e.g. -25.00).' });
      return;
    }
    await runAction(async () => {
      const id = `adj_${crypto.randomUUID()}`;
      await session.commit('AddObligationAdjustment', [
        {
          op: 'insert',
          table: 'obligation_adjustments',
          pk: { id },
          after: {
            id,
            expense_id: expenseId,
            adjustment_type: adjType,
            delta_cents: delta,
            effective_date: todayIsoDate(),
            notes: adjNotes.trim() || null,
            created_at: new Date().toISOString(),
          },
        },
      ]);
      setAdjAmt('');
      setAdjNotes('');
    }, 'Recorded obligation adjustment.');
  }

  async function handleAddReimb() {
    if (!expenseId) return;
    const cents = parseDollarsToCentsInput(reimbAmt, { allowZero: false });
    if (!reimbPayer.trim() || cents === null) {
      setMsg({ kind: 'err', text: 'Enter payer name and positive reimbursement amount.' });
      return;
    }
    await runAction(async () => {
      const id = `reimb_${crypto.randomUUID()}`;
      await session.commit('AddExpenseReimbursement', [
        {
          op: 'insert',
          table: 'expense_reimbursements',
          pk: { id },
          after: {
            id,
            expense_id: expenseId,
            source_type: reimbSource,
            payer_name: reimbPayer.trim(),
            amount_cents: cents,
            reimbursed_date: todayIsoDate(),
            status: 'settled',
            created_at: new Date().toISOString(),
          },
        },
      ]);
      setReimbPayer('');
      setReimbAmt('');
    }, 'Recorded other reimbursement.');
  }

  async function handleAddRevision() {
    if (!expenseId) return;
    const respCents = parseDollarsToCentsInput(revResp, { allowZero: true });
    if (respCents === null || respCents < 0) {
      setMsg({ kind: 'err', text: 'Enter valid patient responsibility cents.' });
      return;
    }
    const allowedCents = revAllowed.trim() ? parseDollarsToCentsInput(revAllowed, { allowZero: true }) : null;
    await runAction(async () => {
      const maxRow = await session.querySql<{ max_rev: number | null }>(
        'SELECT MAX(revision_number) AS max_rev FROM claim_revisions WHERE expense_id = ? AND payer_rank = ?',
        [expenseId, revRank],
      );
      const nextRevNum = Number(maxRow[0]?.max_rev ?? -1) + 1;
      const priorSameRank = revQuery.rows.find(
        (r) => r.payer_rank === revRank && !r.superseded_by_revision_id,
      );
      const activePrimary = revQuery.rows.find(
        (r) => r.payer_rank === 'primary' && !r.superseded_by_revision_id,
      );
      const newRevId = `rev_${crypto.randomUUID()}`;
      const writeSet: RowMutation[] = [
        {
          op: 'insert',
          table: 'claim_revisions',
          pk: { id: newRevId },
          after: {
            id: newRevId,
            expense_id: expenseId,
            payer_rank: revRank,
            revision_number: nextRevNum,
            raw_claim_id: revClaimId.trim() || null,
            based_on_primary_revision_id: revRank === 'secondary' ? (activePrimary?.id ?? null) : null,
            allowed_cents: allowedCents,
            patient_responsibility_cents: respCents,
            recorded_at: new Date().toISOString(),
          },
        },
      ];
      if (priorSameRank) {
        writeSet.push({
          op: 'update',
          table: 'claim_revisions',
          pk: { id: priorSameRank.id },
          after: { superseded_by_revision_id: newRevId },
        });
      }
      await session.commit('AddClaimRevision', writeSet, { expenseId, payerRank: revRank, nextRevNum });
      setRevResp('');
      setRevAllowed('');
      setRevClaimId('');
    }, `Added ${revRank} claim revision.`);
  }

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end"
      style={{ backgroundColor: 'rgba(15, 23, 42, 0.45)' }}
      role="dialog"
      aria-modal="true"
      aria-label="Expense details"
    >
      <div
        className="flex h-full w-full max-w-2xl flex-col overflow-hidden"
        style={{ backgroundColor: 'var(--bg-surface)', borderLeft: '1px solid var(--border-hairline)' }}
      >
        <div
          className="flex items-center justify-between gap-3 px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold">
              {exp?.payee_or_provider ?? 'Expense detail'}
            </h2>
            {exp ? (
              <p className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {exp.service_start_date}, obligation {formatCents(Number(exp.effective_obligation_cents))}, available {formatCents(Number(exp.available_to_reimburse_cents))}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onOpenWhy(expenseId)}
              className="hl-transition rounded-md px-2.5 py-1 text-sm font-medium"
              style={{ border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
            >
              Why
            </button>
            <button
              type="button"
              onClick={onEdit}
              className="hl-transition rounded-md px-2.5 py-1 text-sm font-medium"
              style={{ border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
            >
              Edit
            </button>
            <button type="button" onClick={onClose} aria-label="Close detail drawer" className="p-1" style={{ color: 'var(--text-muted)' }}>
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-6 overflow-auto p-5 text-sm">
          {msg ? (
            <div
              className="rounded-md px-3 py-2"
              style={{
                backgroundColor: msg.kind === 'ok' ? 'var(--accent-tint)' : 'var(--status-crimson-bg)',
                border: `1px solid ${msg.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson-border)'}`,
                color: msg.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson)',
              }}
            >
              {msg.text}
            </div>
          ) : null}

          <section className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">Attached documents</h3>
              <div className="flex flex-wrap items-center gap-2">
                <select value={docType} onChange={(e) => setDocType(e.target.value as typeof docType)} className="px-2 py-1">
                  <option value="eob">EOB</option>
                  <option value="itemized_receipt">Itemized receipt</option>
                  <option value="payment_proof">Payment proof</option>
                  <option value="lmn">LMN</option>
                </select>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="Proof $"
                  value={docAmount}
                  onChange={(e) => setDocAmount(e.target.value)}
                  className="w-24 px-2 py-1 text-right tabular-nums"
                />
                <button
                  type="button"
                  onClick={() => void handleAttachDoc()}
                  className="hl-transition inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium"
                  style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
                >
                  <FilePlus2 size={14} />
                  Attach file
                </button>
              </div>
            </div>
            {docsQuery.rows.length === 0 ? (
              <p style={{ color: 'var(--text-muted)' }}>No documents linked yet.</p>
            ) : (
              <div className="divide-y rounded-lg" style={{ border: '1px solid var(--border-hairline)' }}>
                {docsQuery.rows.map((d) => (
                  <div key={d.link_id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{d.standardized_filename}</div>
                      <div style={{ color: 'var(--text-muted)' }}>
                        {DOC_TYPE_LABELS[d.doc_type] ?? d.doc_type}
                        {d.documented_amount_cents !== null ? `, confirmed ${formatCents(Number(d.documented_amount_cents))}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setPreviewTarget({
                            blobId: d.blob_id,
                            fileName: d.standardized_filename,
                            mimeType: d.mime_type,
                          })
                        }
                        className="hl-transition rounded px-2 py-1 font-medium"
                        style={{ border: '1px solid var(--border-hairline)' }}
                      >
                        Preview
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void runAction(
                            () =>
                              session
                                .commit('UnlinkDocument', [
                                  {
                                    op: 'update',
                                    table: 'document_links',
                                    pk: { id: d.link_id },
                                    after: { deleted_at: new Date().toISOString() },
                                  },
                                ])
                                .then(() => undefined),
                            'Unlinked document.',
                          )
                        }
                        aria-label={`Unlink ${d.standardized_filename}`}
                        className="p-1"
                        style={{ color: 'var(--status-crimson)' }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-2.5 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
            <h3 className="font-semibold">Itemized lines</h3>
            <div className="flex flex-wrap gap-2">
              <input type="text" placeholder="Line description" value={itemDesc} onChange={(e) => setItemDesc(e.target.value)} className="min-w-[160px] flex-1 px-2.5 py-1" />
              <input type="text" inputMode="decimal" placeholder="$" value={itemAmt} onChange={(e) => setItemAmt(e.target.value)} className="w-24 px-2 py-1 text-right tabular-nums" />
              <select value={itemElig} onChange={(e) => setItemElig(e.target.value as typeof itemElig)} className="px-2 py-1">
                <option value="eligible">Eligible</option>
                <option value="ineligible">Ineligible</option>
                <option value="conditional_lmn">Needs LMN</option>
              </select>
              <button type="button" onClick={() => void handleAddItem()} className="rounded-md px-2.5 py-1 font-medium" style={{ border: '1px solid var(--border-hairline)' }}>
                Add line
              </button>
            </div>
            {itemsQuery.rows.map((item) => (
              <div key={item.id} className="flex items-center justify-between gap-2 py-1">
                <span>
                  {item.description} ({item.hsa_eligibility})
                </span>
                <div className="flex items-center gap-2">
                  <span className="tabular-nums">{formatCents(Number(item.amount_cents))}</span>
                  <button
                    type="button"
                    onClick={() =>
                      void runAction(
                        () =>
                          session
                            .commit('DeleteExpenseItem', [
                              {
                                op: 'update',
                                table: 'expense_items',
                                pk: { id: item.id },
                                after: { deleted_at: new Date().toISOString() },
                              },
                            ])
                            .then(() => undefined),
                        'Removed itemized line.',
                      )
                    }
                    className="p-0.5"
                    style={{ color: 'var(--status-crimson)' }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </section>

          <section className="space-y-2.5 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
            <h3 className="font-semibold">Obligation adjustments</h3>
            <div className="flex flex-wrap gap-2">
              <select value={adjType} onChange={(e) => setAdjType(e.target.value)} className="px-2 py-1">
                <option value="charity_writeoff">Charity write-off</option>
                <option value="prompt_pay_discount">Prompt pay discount</option>
                <option value="provider_courtesy">Provider courtesy</option>
                <option value="balance_bill_addition">Balance bill addition</option>
                <option value="other">Other</option>
              </select>
              <input type="text" inputMode="decimal" placeholder="-25.00" value={adjAmt} onChange={(e) => setAdjAmt(e.target.value)} className="w-24 px-2 py-1 text-right tabular-nums" />
              <input type="text" placeholder="Note" value={adjNotes} onChange={(e) => setAdjNotes(e.target.value)} className="min-w-[120px] flex-1 px-2 py-1" />
              <button type="button" onClick={() => void handleAddAdjustment()} className="rounded-md px-2.5 py-1 font-medium" style={{ border: '1px solid var(--border-hairline)' }}>
                Add
              </button>
            </div>
            {adjQuery.rows.map((a) => (
              <div key={a.id} className="flex items-center justify-between gap-2 py-1">
                <span>
                  {a.adjustment_type.replaceAll('_', ' ')} ({a.effective_date})
                </span>
                <span className="tabular-nums">{formatCents(Number(a.delta_cents))}</span>
              </div>
            ))}
          </section>

          <section className="space-y-2.5 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
            <h3 className="font-semibold">Other reimbursements (FSA, HRA, secondary check)</h3>
            <div className="flex flex-wrap gap-2">
              <select value={reimbSource} onChange={(e) => setReimbSource(e.target.value)} className="px-2 py-1">
                <option value="fsa">FSA</option>
                <option value="lpfsa">LPFSA</option>
                <option value="hra">HRA</option>
                <option value="secondary_payer_check">Secondary check</option>
                <option value="auto_med_pay">Auto MedPay</option>
                <option value="other">Other</option>
              </select>
              <input type="text" placeholder="Payer name" value={reimbPayer} onChange={(e) => setReimbPayer(e.target.value)} className="min-w-[120px] flex-1 px-2 py-1" />
              <input type="text" inputMode="decimal" placeholder="$" value={reimbAmt} onChange={(e) => setReimbAmt(e.target.value)} className="w-24 px-2 py-1 text-right tabular-nums" />
              <button type="button" onClick={() => void handleAddReimb()} className="rounded-md px-2.5 py-1 font-medium" style={{ border: '1px solid var(--border-hairline)' }}>
                Add
              </button>
            </div>
            {reimbQuery.rows.map((r) => (
              <div key={r.id} className="flex items-center justify-between gap-2 py-1">
                <span>
                  {r.source_type.toUpperCase()} {r.payer_name} ({r.reimbursed_date})
                </span>
                <span className="tabular-nums">{formatCents(Number(r.amount_cents))}</span>
              </div>
            ))}
          </section>

          <section className="space-y-2.5 border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
            <h3 className="font-semibold">Claim revisions (00 to 01 and secondary COB)</h3>
            <div className="flex flex-wrap gap-2">
              <select value={revRank} onChange={(e) => setRevRank(e.target.value as 'primary' | 'secondary')} className="px-2 py-1">
                <option value="primary">Primary</option>
                <option value="secondary">Secondary COB</option>
              </select>
              <input type="text" inputMode="decimal" placeholder="Allowed $" value={revAllowed} onChange={(e) => setRevAllowed(e.target.value)} className="w-24 px-2 py-1 text-right tabular-nums" />
              <input type="text" inputMode="decimal" placeholder="Resp. $" value={revResp} onChange={(e) => setRevResp(e.target.value)} className="w-24 px-2 py-1 text-right tabular-nums" />
              <input type="text" placeholder="Claim #" value={revClaimId} onChange={(e) => setRevClaimId(e.target.value)} className="min-w-[100px] flex-1 px-2 py-1" />
              <button type="button" onClick={() => void handleAddRevision()} className="rounded-md px-2.5 py-1 font-medium" style={{ border: '1px solid var(--border-hairline)' }}>
                Add revision
              </button>
            </div>
            {revQuery.rows.map((rev) => (
              <div key={rev.id} className="flex items-center justify-between gap-2 py-1">
                <span>
                  {rev.payer_rank} rev {rev.revision_number}
                  {rev.raw_claim_id ? ` (${rev.raw_claim_id})` : ''}
                  {rev.superseded_by_revision_id ? ' (superseded)' : ''}
                </span>
                <span className="tabular-nums">
                  {formatCents(Number(rev.patient_responsibility_cents))}
                </span>
              </div>
            ))}
          </section>

          <section className="border-t pt-4" style={{ borderColor: 'var(--border-hairline)' }}>
            <button
              type="button"
              onClick={() =>
                void runAction(
                  async () => {
                    await session.commit('SoftDeleteExpense', [
                      {
                        op: 'update',
                        table: 'expenses',
                        pk: { id: expenseId },
                        after: { deleted_at: new Date().toISOString() },
                      },
                    ]);
                    onClose();
                  },
                  'Archived expense.',
                )
              }
              className="hl-transition rounded-md px-3 py-1.5 font-medium"
              style={{ border: '1px solid var(--status-crimson-border)', color: 'var(--status-crimson)' }}
            >
              Archive expense ({centsToDollarsInput(exp?.base_obligation_cents ?? 0)})
            </button>
          </section>
        </div>
      </div>

      <VaultDocumentModal target={previewTarget} onClose={() => setPreviewTarget(null)} />
    </div>
  );
}
