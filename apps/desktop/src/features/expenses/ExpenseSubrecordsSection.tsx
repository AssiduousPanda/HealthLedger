/**
 * Progressive-disclosure subrecords section inside Encounter Detail (`M3b` + Stitch).
 * Covers itemized receipt lines, obligation adjustments, other reimbursements,
 * claim revisions (`00 -> 01` & secondary COB), and archiving the encounter.
 */

import { useState } from 'react';
import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import type { RowMutation } from '../../../../../packages/core/src/index';
import {
  centsToDollarsInput,
  formatCents,
  parseDollarsToCentsInput,
  todayIsoDate,
} from '../../lib/money';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';

interface ExpenseSubrecordsSectionProps {
  expenseId: string;
  baseObligationCents: number;
  onArchived: () => void;
  onFeedback: (msg: { kind: 'ok' | 'err'; text: string }) => void;
}

export function ExpenseSubrecordsSection({
  expenseId,
  baseObligationCents,
  onArchived,
  onFeedback,
}: ExpenseSubrecordsSectionProps) {
  const session = useVaultSession();
  const [open, setOpen] = useState(false);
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

  const itemsQuery = useVaultQuery<{
    id: string;
    description: string;
    amount_cents: number;
    hsa_eligibility: string;
  }>(
    open
      ? 'SELECT id, description, amount_cents, hsa_eligibility FROM expense_items WHERE expense_id = ? AND deleted_at IS NULL ORDER BY line_index ASC'
      : 'SELECT 1 WHERE 0',
    open ? [expenseId] : [],
  );

  const adjQuery = useVaultQuery<{
    id: string;
    adjustment_type: string;
    delta_cents: number;
    effective_date: string;
  }>(
    open
      ? 'SELECT id, adjustment_type, delta_cents, effective_date FROM obligation_adjustments WHERE expense_id = ? AND deleted_at IS NULL ORDER BY effective_date DESC'
      : 'SELECT 1 WHERE 0',
    open ? [expenseId] : [],
  );

  const reimbQuery = useVaultQuery<{
    id: string;
    source_type: string;
    payer_name: string;
    amount_cents: number;
    reimbursed_date: string;
  }>(
    open
      ? 'SELECT id, source_type, payer_name, amount_cents, reimbursed_date FROM expense_reimbursements WHERE expense_id = ? AND deleted_at IS NULL ORDER BY reimbursed_date DESC'
      : 'SELECT 1 WHERE 0',
    open ? [expenseId] : [],
  );

  const revQuery = useVaultQuery<{
    id: string;
    payer_rank: string;
    revision_number: number;
    raw_claim_id: string | null;
    patient_responsibility_cents: number;
    superseded_by_revision_id: string | null;
  }>(
    open
      ? `SELECT id, payer_rank, revision_number, raw_claim_id, patient_responsibility_cents, superseded_by_revision_id
         FROM claim_revisions WHERE expense_id = ? AND deleted_at IS NULL ORDER BY payer_rank ASC, revision_number DESC`
      : 'SELECT 1 WHERE 0',
    open ? [expenseId] : [],
  );

  async function runAction(fn: () => Promise<void>, okText: string) {
    try {
      await fn();
      onFeedback({ kind: 'ok', text: okText });
    } catch (err) {
      onFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handleAddItem() {
    const cents = parseDollarsToCentsInput(itemAmt, { allowZero: true });
    if (!itemDesc.trim() || cents === null) {
      onFeedback({ kind: 'err', text: 'Enter item description and valid amount.' });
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
    const delta = parseDollarsToCentsInput(adjAmt, { allowNegative: true, allowZero: false });
    if (delta === null) {
      onFeedback({ kind: 'err', text: 'Enter a nonzero signed adjustment amount (e.g. -25.00).' });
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
    const cents = parseDollarsToCentsInput(reimbAmt, { allowZero: false });
    if (!reimbPayer.trim() || cents === null) {
      onFeedback({ kind: 'err', text: 'Enter payer name and positive reimbursement amount.' });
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
    const respCents = parseDollarsToCentsInput(revResp, { allowZero: true });
    if (respCents === null || respCents < 0) {
      onFeedback({ kind: 'err', text: 'Enter a valid patient responsibility amount.' });
      return;
    }
    const allowedCents = revAllowed.trim()
      ? parseDollarsToCentsInput(revAllowed, { allowZero: true })
      : null;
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
            based_on_primary_revision_id:
              revRank === 'secondary' ? (activePrimary?.id ?? null) : null,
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
    <section
      className="overflow-hidden rounded-lg"
      style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="hl-transition flex w-full items-center justify-between px-5 py-3 text-left text-sm"
        style={{ backgroundColor: 'var(--surface-container-low)' }}
      >
        <span className="flex items-center gap-2 font-medium">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          Advanced Claim Details, Itemized Lines & Archive
        </span>
        <span className="hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
          {open ? 'Hide' : 'Expand'}
        </span>
      </button>

      {open ? (
        <div className="space-y-5 p-5 text-sm" style={{ borderTop: '1px solid var(--outline)' }}>
          <div className="space-y-2">
            <h3 className="font-semibold">Itemized lines</h3>
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                placeholder="Line description"
                value={itemDesc}
                onChange={(e) => setItemDesc(e.target.value)}
                className="min-w-[140px] flex-1 px-2.5 py-1"
              />
              <input
                type="text"
                inputMode="decimal"
                placeholder="$"
                value={itemAmt}
                onChange={(e) => setItemAmt(e.target.value)}
                className="w-24 px-2 py-1 text-right tabular-nums"
              />
              <select
                value={itemElig}
                onChange={(e) => setItemElig(e.target.value as typeof itemElig)}
                className="px-2 py-1"
              >
                <option value="eligible">Eligible</option>
                <option value="ineligible">Ineligible</option>
                <option value="conditional_lmn">Needs LMN</option>
              </select>
              <button
                type="button"
                onClick={() => void handleAddItem()}
                className="hl-transition rounded px-2.5 py-1 hl-label-sm"
                style={{ border: '1px solid var(--outline)' }}
              >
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
                    style={{ color: 'var(--error)' }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="space-y-2 pt-4" style={{ borderTop: '1px solid var(--outline)' }}>
            <h3 className="font-semibold">Obligation adjustments</h3>
            <div className="flex flex-wrap gap-2">
              <select value={adjType} onChange={(e) => setAdjType(e.target.value)} className="px-2 py-1">
                <option value="charity_writeoff">Charity write-off</option>
                <option value="prompt_pay_discount">Prompt pay discount</option>
                <option value="provider_courtesy">Provider courtesy</option>
                <option value="balance_bill_addition">Balance bill addition</option>
                <option value="other">Other</option>
              </select>
              <input
                type="text"
                inputMode="decimal"
                placeholder="-25.00"
                value={adjAmt}
                onChange={(e) => setAdjAmt(e.target.value)}
                className="w-24 px-2 py-1 text-right tabular-nums"
              />
              <input
                type="text"
                placeholder="Note"
                value={adjNotes}
                onChange={(e) => setAdjNotes(e.target.value)}
                className="min-w-[100px] flex-1 px-2 py-1"
              />
              <button
                type="button"
                onClick={() => void handleAddAdjustment()}
                className="hl-transition rounded px-2.5 py-1 hl-label-sm"
                style={{ border: '1px solid var(--outline)' }}
              >
                Add
              </button>
            </div>
            {adjQuery.rows.map((a) => (
              <div key={a.id} className="flex items-center justify-between py-1">
                <span>
                  {a.adjustment_type.replaceAll('_', ' ')} ({a.effective_date})
                </span>
                <span className="tabular-nums">{formatCents(Number(a.delta_cents))}</span>
              </div>
            ))}
          </div>

          <div className="space-y-2 pt-4" style={{ borderTop: '1px solid var(--outline)' }}>
            <h3 className="font-semibold">Other reimbursements (FSA, HRA, secondary check)</h3>
            <div className="flex flex-wrap gap-2">
              <select
                value={reimbSource}
                onChange={(e) => setReimbSource(e.target.value)}
                className="px-2 py-1"
              >
                <option value="fsa">FSA</option>
                <option value="lpfsa">LPFSA</option>
                <option value="hra">HRA</option>
                <option value="secondary_payer_check">Secondary check</option>
                <option value="auto_med_pay">Auto MedPay</option>
                <option value="other">Other</option>
              </select>
              <input
                type="text"
                placeholder="Payer name"
                value={reimbPayer}
                onChange={(e) => setReimbPayer(e.target.value)}
                className="min-w-[110px] flex-1 px-2 py-1"
              />
              <input
                type="text"
                inputMode="decimal"
                placeholder="$"
                value={reimbAmt}
                onChange={(e) => setReimbAmt(e.target.value)}
                className="w-24 px-2 py-1 text-right tabular-nums"
              />
              <button
                type="button"
                onClick={() => void handleAddReimb()}
                className="hl-transition rounded px-2.5 py-1 hl-label-sm"
                style={{ border: '1px solid var(--outline)' }}
              >
                Add
              </button>
            </div>
            {reimbQuery.rows.map((r) => (
              <div key={r.id} className="flex items-center justify-between py-1">
                <span>
                  {r.source_type.toUpperCase()} {r.payer_name} ({r.reimbursed_date})
                </span>
                <span className="tabular-nums">{formatCents(Number(r.amount_cents))}</span>
              </div>
            ))}
          </div>

          <div className="space-y-2 pt-4" style={{ borderTop: '1px solid var(--outline)' }}>
            <h3 className="font-semibold">Claim revisions (00 to 01 and secondary COB)</h3>
            <div className="flex flex-wrap gap-2">
              <select
                value={revRank}
                onChange={(e) => setRevRank(e.target.value as 'primary' | 'secondary')}
                className="px-2 py-1"
              >
                <option value="primary">Primary</option>
                <option value="secondary">Secondary COB</option>
              </select>
              <input
                type="text"
                inputMode="decimal"
                placeholder="Allowed $"
                value={revAllowed}
                onChange={(e) => setRevAllowed(e.target.value)}
                className="w-24 px-2 py-1 text-right tabular-nums"
              />
              <input
                type="text"
                inputMode="decimal"
                placeholder="Resp. $"
                value={revResp}
                onChange={(e) => setRevResp(e.target.value)}
                className="w-24 px-2 py-1 text-right tabular-nums"
              />
              <input
                type="text"
                placeholder="Claim #"
                value={revClaimId}
                onChange={(e) => setRevClaimId(e.target.value)}
                className="min-w-[90px] flex-1 px-2 py-1"
              />
              <button
                type="button"
                onClick={() => void handleAddRevision()}
                className="hl-transition rounded px-2.5 py-1 hl-label-sm"
                style={{ border: '1px solid var(--outline)' }}
              >
                Add revision
              </button>
            </div>
            {revQuery.rows.map((rev) => (
              <div key={rev.id} className="flex items-center justify-between py-1">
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
          </div>

          <div className="pt-4" style={{ borderTop: '1px solid var(--outline)' }}>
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
                    onArchived();
                  },
                  'Archived encounter.',
                )
              }
              className="hl-transition rounded px-3 py-1.5 hl-label-sm"
              style={{ border: '1px solid var(--status-crimson-border)', color: 'var(--error)' }}
            >
              Archive encounter ({centsToDollarsInput(baseObligationCents)})
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
