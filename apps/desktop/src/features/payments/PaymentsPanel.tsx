/**
 * Payments & Canonical Refunds workspace (`M3b`).
 */

import { useState } from 'react';
import { Plus, RotateCcw } from 'lucide-react';
import {
  VaultDocumentModal,
  type VaultDocumentPreviewTarget,
} from '../../components/VaultDocumentModal';
import { formatCents } from '../../lib/money';
import { useVaultQuery } from '../../worker/vaultClient';
import { PaymentFormModal } from './PaymentFormModal';

export function PaymentsPanel() {
  const [modalMode, setModalMode] = useState<'payment' | 'refund' | null>(null);
  const [previewTarget, setPreviewTarget] = useState<VaultDocumentPreviewTarget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const paymentsQuery = useVaultQuery<{
    id: string;
    payment_date: string;
    payee: string;
    total_paid_cents: number;
    payment_method: string | null;
    card_last4: string | null;
    paid_directly_with_hsa: number;
    payment_status: string;
    refund_of_payment_id: string | null;
    allocated_cents: number;
    refunded_cents: number;
    proof_blob_id: string | null;
    proof_filename: string | null;
    proof_mime_type: string | null;
  }>(`
    SELECT
      pt.id, pt.payment_date, pt.payee, pt.total_paid_cents, pt.payment_method,
      pt.card_last4, pt.paid_directly_with_hsa, pt.payment_status, pt.refund_of_payment_id,
      COALESCE((
        SELECT SUM(pa.allocated_cents) FROM payment_allocations pa
        WHERE pa.payment_id = pt.id AND pa.deleted_at IS NULL
      ), 0) AS allocated_cents,
      COALESCE((
        SELECT SUM(r.total_paid_cents) FROM payment_transactions r
        WHERE r.refund_of_payment_id = pt.id AND r.deleted_at IS NULL AND r.payment_status = 'paid'
      ), 0) AS refunded_cents,
      (SELECT d.blob_id FROM document_links dl JOIN documents d ON d.id = dl.document_id
       WHERE dl.target_type = 'payment' AND dl.target_id = pt.id AND dl.deleted_at IS NULL AND d.deleted_at IS NULL
       LIMIT 1) AS proof_blob_id,
      (SELECT d.standardized_filename FROM document_links dl JOIN documents d ON d.id = dl.document_id
       WHERE dl.target_type = 'payment' AND dl.target_id = pt.id AND dl.deleted_at IS NULL AND d.deleted_at IS NULL
       LIMIT 1) AS proof_filename,
      (SELECT d.mime_type FROM document_links dl JOIN documents d ON d.id = dl.document_id
       WHERE dl.target_type = 'payment' AND dl.target_id = pt.id AND dl.deleted_at IS NULL AND d.deleted_at IS NULL
       LIMIT 1) AS proof_mime_type
    FROM payment_transactions pt
    WHERE pt.deleted_at IS NULL
    ORDER BY pt.payment_date DESC, pt.created_at DESC
  `);

  const expensesQuery = useVaultQuery<{
    id: string;
    service_start_date: string;
    payee_or_provider: string;
    balance_cents: number;
  }>(`
    SELECT e.id, e.service_start_date, e.payee_or_provider,
           MAX(0, v.effective_obligation_cents - v.net_paid_cents) AS balance_cents
    FROM expenses e JOIN v_expense_substantiation v ON v.expense_id = e.id
    WHERE e.deleted_at IS NULL
    ORDER BY e.service_start_date DESC
  `);

  const hsaAccountsQuery = useVaultQuery<{ id: string; custodian_name: string }>(
    'SELECT id, custodian_name FROM hsa_accounts WHERE deleted_at IS NULL ORDER BY custodian_name ASC',
  );

  const positiveParents = paymentsQuery.rows.filter(
    (p) => p.payment_status === 'paid' && Number(p.total_paid_cents) > 0 && !p.refund_of_payment_id,
  );

  const totalPaidCents = paymentsQuery.rows
    .filter((p) => p.payment_status === 'paid')
    .reduce((acc, p) => acc + Number(p.total_paid_cents), 0);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Payments and refunds</h1>
          <p className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
            Net paid across {paymentsQuery.rows.length} record(s): {formatCents(totalPaidCents)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={positiveParents.length === 0}
            onClick={() => setModalMode('refund')}
            className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-40"
            style={{ border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
          >
            <RotateCcw size={14} />
            Record refund
          </button>
          <button
            type="button"
            onClick={() => setModalMode('payment')}
            className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-sm font-medium"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
          >
            <Plus size={15} />
            Record payment
          </button>
        </div>
      </div>

      {notice ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor: 'var(--accent-tint)',
            border: '1px solid var(--accent-primary)',
            color: 'var(--accent-primary)',
          }}
        >
          {notice}
        </div>
      ) : null}

      <section
        className="overflow-hidden rounded-xl"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        {paymentsQuery.rows.length === 0 ? (
          <div className="px-5 py-8 text-sm" style={{ color: 'var(--text-muted)' }}>
            No payments recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-hairline)' }}>
                  <th className="px-4 py-2.5 font-medium">Date</th>
                  <th className="px-4 py-2.5 font-medium">Payee</th>
                  <th className="px-4 py-2.5 font-medium">Method</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 text-right font-medium">Total</th>
                  <th className="px-4 py-2.5 text-right font-medium">Allocated</th>
                  <th className="px-4 py-2.5 font-medium">Proof</th>
                </tr>
              </thead>
              <tbody>
                {paymentsQuery.rows.map((p) => {
                  const isRefund = Boolean(p.refund_of_payment_id) || Number(p.total_paid_cents) < 0;
                  return (
                    <tr key={p.id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                      <td className="px-4 py-2.5 tabular-nums whitespace-nowrap">{p.payment_date}</td>
                      <td className="px-4 py-2.5">
                        <div className="font-medium">{p.payee}</div>
                        {isRefund ? (
                          <div className="text-xs" style={{ color: 'var(--status-amber)' }}>
                            Refund transaction
                          </div>
                        ) : Number(p.paid_directly_with_hsa) === 1 ? (
                          <div className="text-xs" style={{ color: 'var(--accent-primary)' }}>
                            Direct HSA card
                          </div>
                        ) : null}
                      </td>
                      <td className="px-4 py-2.5" style={{ color: 'var(--text-muted)' }}>
                        {p.payment_method ?? 'unspecified'}
                        {p.card_last4 ? ` (${p.card_last4})` : ''}
                      </td>
                      <td className="px-4 py-2.5">{p.payment_status}</td>
                      <td
                        className="px-4 py-2.5 text-right tabular-nums font-medium"
                        style={isRefund ? { color: 'var(--status-amber)' } : undefined}
                      >
                        {formatCents(Number(p.total_paid_cents))}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums">
                        {formatCents(Number(p.allocated_cents))}
                      </td>
                      <td className="px-4 py-2.5">
                        {p.proof_blob_id && p.proof_filename ? (
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewTarget({
                                blobId: p.proof_blob_id!,
                                fileName: p.proof_filename!,
                                mimeType: p.proof_mime_type || 'application/pdf',
                              })
                            }
                            className="hl-transition font-medium underline underline-offset-2"
                            style={{ color: 'var(--accent-primary)' }}
                          >
                            Preview
                          </button>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>None</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {modalMode ? (
        <PaymentFormModal
          key={modalMode}
          mode={modalMode}
          expenses={expensesQuery.rows}
          hsaAccounts={hsaAccountsQuery.rows}
          parentPayments={positiveParents}
          onClose={() => setModalMode(null)}
          onSaved={(msg) => {
            setModalMode(null);
            setNotice(msg);
          }}
        />
      ) : null}

      <VaultDocumentModal target={previewTarget} onClose={() => setPreviewTarget(null)} />
    </div>
  );
}
